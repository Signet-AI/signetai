import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRemoteHostFeatures } from "../../runtime/operator/settings";
import { remoteHostFeatures, replaceRemoteHostFeatures } from "./host-features";

test("invalid remote policy is ignored locally and fails closed without aborting organization startup", async () => {
	const root = await mkdtemp(join(tmpdir(), "remote-policy-"));
	try {
		for (const [content, mode] of [
			['["git.sync"]', 0o644],
			["broken", 0o600],
		] as const) {
			const file = join(root, "remote-host-features.json");
			await writeFile(file, content);
			await chmod(file, mode);
			replaceRemoteHostFeatures(["git.sync"]);
			expect(await loadRemoteHostFeatures(root, false)).toBe("ignored");
			expect(remoteHostFeatures()).toEqual([]);
			expect(await loadRemoteHostFeatures(root, true)).toMatch(/^invalid\(.+\)$/);
			expect(remoteHostFeatures()).toEqual([]);
		}
	} finally {
		replaceRemoteHostFeatures([]);
		await rm(root, { recursive: true, force: true });
	}
});
