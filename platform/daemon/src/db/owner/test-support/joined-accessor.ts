import { migrate } from "@signet/core-binding";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { initDbAccessorLite } from "../accessor";
import { getDbOwner } from "../runtime";

export async function initJoinedDbAccessor(path: string, opts?: { readonly agentsDir?: string }): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const owner = await getDbOwner(path);
	await owner.initialize(opts?.agentsDir);
	initDbAccessorLite(
		path,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => owner.retireWrites(),
	);
}
