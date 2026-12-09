import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { initDbAccessorLite } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";

export async function initTestDbAccessor(path: string, opts?: { readonly agentsDir?: string }): Promise<void> {
	mkdirSync(dirname(path), { recursive: true });
	if (!existsSync(path)) writeFileSync(path, "", { flag: "wx" });
	const owner = await getDbOwner(path);
	const initialized = await owner.initialize(opts?.agentsDir);
	initDbAccessorLite(
		path,
		initialized.extensionPath ?? "",
		() => owner.health(),
		() => owner.retireWrites(),
	);
}
